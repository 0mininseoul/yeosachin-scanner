/**
 * The landing names a registration deadline and counts down to it: every day at 14:00 KST, moving on to the next
 * day's 14:00 once it passes (owner decision 2026-12-11, replacing the one-off 12/11 14:00 deadline and its 12/31
 * extension). Registration itself stays open, and so do the earlybird prices (cherry_offers earlybird_* have no
 * end since 2026-12-11); only the date in the copy and the countdown move.
 *
 * The last deadline is 12/20 14:00 (owner decision 2026-12-20). From then on the landing has no countdown and no
 * closing copy, and the plan card has no registration bar; registration and its prices stay as they are.
 *
 * public/cherry/landing.html is written for the first deadline, 12/11 14:00. Each request swaps that date for the
 * next deadline. Search and share tags name no date at all, because crawlers keep them long after the day: they say
 * the registration is closing soon, and the share card is the one without a deadline on it.
 *
 * Discounts are named only in the FAQ.
 */
export const CHERRY_DEADLINE_HOUR_KST = 14;

const KST_MS = 9 * 3_600_000;
const DAY_MS = 86_400_000;

/** The last registration deadline: nothing counts down from this moment on. */
export const CHERRY_LAST_DEADLINE = Date.parse('2026-12-20T14:00:00+09:00');

/** The next 14:00 KST strictly after `now`: today's until it passes, then tomorrow's. Null once the last one passes. */
export function cherryRegistrationDeadline(now = Date.now()): number | null {
    if (now >= CHERRY_LAST_DEADLINE) return null;
    const kstDayStart = Math.floor((now + KST_MS) / DAY_MS) * DAY_MS - KST_MS;
    const today = kstDayStart + CHERRY_DEADLINE_HOUR_KST * 3_600_000;
    return today > now ? today : today + DAY_MS;
}

/** "12월 12일 오후 2시" for a deadline. */
export function cherryDeadlineLabel(at: number): string {
    const day = new Date(at + KST_MS);
    return `${day.getUTCMonth() + 1}월 ${day.getUTCDate()}일 오후 2시`;
}

/** "2026-12-12T14:00:00+09:00" for a deadline, as the landing's countdown boards read it. */
function deadlineIso(at: number): string {
    const day = new Date(at + KST_MS);
    const two = (value: number) => String(value).padStart(2, '0');
    return `${day.getUTCFullYear()}-${two(day.getUTCMonth() + 1)}-${two(day.getUTCDate())}T${two(CHERRY_DEADLINE_HOUR_KST)}:00:00+09:00`;
}

/** The deadline written in public/cherry/landing.html. */
export const SOURCE_DEADLINE = '12월 11일 오후 2시';
const SOURCE_DEADLINE_AT = 'data-deadline-at="2026-12-11T14:00:00+09:00"';
const DEADLINE_LABEL = `${SOURCE_DEADLINE} 신규 등록 마감`;
const SOON_LABEL = '신규 등록이 곧 마감돼요';

/** Search and share tags in the landing source, and their dateless form. Each rule must match (see the test). */
export const SHARE_TAG_COPY: readonly (readonly [from: string, to: string])[] = [
    [` ${DEADLINE_LABEL}.">`, ` ${SOON_LABEL}.">`],
    [` · ${DEADLINE_LABEL}">`, ` · ${SOON_LABEL}">`],
    // The alt text follows the card, which now says this instead of a date.
    [`체리 캐릭터와 ${DEADLINE_LABEL}">`, '체리 캐릭터와 새 맞팔이 생기면 바로 알려드려요">'],
];

/** Boards, pills and lines in the landing source that only make sense while a deadline is running. */
const UNTIL_DEADLINE = /[ \t]*<!-- until-deadline -->[\s\S]*?<!-- \/until-deadline -->\n?/g;

/** The copy that stays after the last deadline, without dates or "closing soon". Each rule must match (see the test). */
export const AFTER_DEADLINE_COPY: readonly (readonly [from: string, to: string])[] = [
    [` ${DEADLINE_LABEL}.">`, '">'],
    [` · ${DEADLINE_LABEL}">`, '">'],
    SHARE_TAG_COPY[2],
    [`${SOURCE_DEADLINE},<br>신규 등록이 닫혀요<br><em>`, '<em>'],
    [`체리는 <b>${SOURCE_DEADLINE}에 신규 등록을 마감</b>하고, 그 뒤로는 당분간 새로 등록할 수 없어요. `, ''],
    [`<summary>얼리버드 할인은 언제까지인가요?</summary><p>${SOURCE_DEADLINE}까지 결제하면`,
        '<summary>얼리버드 할인을 받을 수 있나요?</summary><p>지금 결제하면'],
    [`<span class="dock-when">${SOURCE_DEADLINE}</span> <span class="dock-deal">신규 등록이 곧 마감돼요</span>`,
        '<span class="dock-when">남친이 맞팔하면</span> <span class="dock-deal">바로 카톡으로</span>'],
];

/** The landing source for the deadline in force at `now`, before the variant swaps. */
export function landingCopyFor(html: string, now = Date.now()): string {
    const at = cherryRegistrationDeadline(now);
    if (at === null) {
        return AFTER_DEADLINE_COPY.reduce((page, [from, to]) => page.replaceAll(from, to), html.replace(UNTIL_DEADLINE, ''));
    }
    const end = html.indexOf('</head>');
    const head = SHARE_TAG_COPY.reduce((page, [from, to]) => page.replaceAll(from, to), html.slice(0, end));
    return (head + html.slice(end))
        .replaceAll(SOURCE_DEADLINE_AT, `data-deadline-at="${deadlineIso(at)}"`)
        .replaceAll(SOURCE_DEADLINE, cherryDeadlineLabel(at));
}

/** After the variant swaps: the share card without a date (og-regular), since the date moves every day. */
export function shareImagesFor(html: string): string {
    return html.replace(/https:\/\/yeosachin\.com\/cherry\/og-closing(-crush|-ex)?\.jpg/g,
        (_, arm: string | undefined) => `https://yeosachin.com/cherry/og${arm ?? ''}-regular.jpg`);
}

/**
 * The CDN keeps a page no later than the deadline it names: in the last 65 minutes (300s fresh plus 3600s stale)
 * before it the max-age is the whole seconds left, and the last second is not cached at all.
 */
export function cherryLandingCacheControl(now = Date.now()): string {
    const leftMs = (cherryRegistrationDeadline(now) ?? Infinity) - now;
    if (leftMs >= 3_900_000) return 'public, s-maxage=300, stale-while-revalidate=3600';
    if (leftMs < 1000) return 'private, no-store';
    return `public, s-maxage=${Math.min(300, Math.floor(leftMs / 1000))}`;
}
