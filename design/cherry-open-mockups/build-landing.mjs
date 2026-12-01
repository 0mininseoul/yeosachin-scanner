// Builds 01-landing.html from the live landing page so every unchanged line stays verbatim.
// Only the launch changes are applied: hero ID input, CTAs -> "지금 바로 확인하기", reservation form removed, tiny "신고" link.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
let html = readFileSync(here('../../public/cherry/landing.html'), 'utf8');

function swap(from, to) {
  if (!html.includes(from)) throw new Error(`landing.html no longer contains: ${from.slice(0, 80)}`);
  html = html.replace(from, to);
}

// Scripts: no intro, no reservation logic, no analytics. A small mockup script mounts the 3D stages.
swap('<script src="/cherry/intro.js"></script>', '');
swap('<script type="module" src="/cherry/landing.js?v=2"></script>',
  '<link rel="stylesheet" href="/m/landing-open.css">\n    <script type="module" src="/m/landing-open.js"></script>');
swap('<script defer src="/cherry/analytics.js?v=2"></script>', '');

// Header CTA.
swap('<a class="button button--small button--outline" href="#waitlist" data-reservation-cta>사전 예약</a>',
  '<a class="button button--small button--outline" href="#check" data-check-cta>지금 바로 확인하기</a>');

// Hero: the two buttons become the ID field + primary button; the example link stays as a quiet link.
swap(`<div class="hero-actions">
            <a class="button button--dark" href="#waitlist"><span data-reservation-cta>사전 예약하기</span></a>
            <a class="button button--outline" href="#example">알림 예시 보기</a>
          </div>`,
`<form class="check-form" id="check" action="#" onsubmit="return false">
            <label class="check-field" for="check-id"><span class="check-at" aria-hidden="true">@</span><input id="check-id" name="username" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="남친 인스타그램 아이디"></label>
            <button class="button button--dark check-submit" type="submit">지금 바로 확인하기</button>
            <a class="check-example" href="#example">알림 예시 보기</a>
          </form>`);

// Bottom CTA: copy stays; the invitation pass and the reservation form are replaced by one button.
html = html.replace(/\s*<div class="pass" data-pass[\s\S]*?<span class="pass-stamp">등록 완료<\/span>\s*<\/div>\s*<\/div>/, '');
html = html.replace(/<div class="form-card">[\s\S]*?id="reservation-closed"[\s\S]*?<\/div>\s*<\/div>/,
  `<div class="open-cta">
          <a class="button button--dark" href="#check" data-check-cta>지금 분석하기</a>
        </div>`);
if (html.includes('interest-form') || html.includes('pass-stamp')) throw new Error('reservation form/pass still present');

// Floating dock: timer removed, CTA renamed (kept hidden in the still render).
html = html.replace(/<p class="dock-timer[\s\S]*?<\/p><\/div>/, '</div>');
swap('<a class="button button--dark" href="#waitlist"><span data-reservation-cta>사전 예약하기</span></a>',
  '<a class="button button--dark" href="#check" data-check-cta>지금 바로 확인하기</a>');
if (html.includes('href="#waitlist"')) throw new Error('a reservation CTA is left');

// Footer: business info folds behind a small "사업자 정보" toggle (12/1 decision); report link in the corner.
swap('<p class="footer-business" lang="en">', '<details class="footer-business"><summary>사업자 정보</summary><p lang="en">');
swap('</p>\n    </footer>', '</p></details>\n      <a class="footer-report" href="#report">신고</a>\n    </footer>');


// Launch copy: the "300명 프라이빗 오픈" story becomes "언제 닫힐지 몰라요" + 12/10 early-bird offer.
const EARLYBIRD = '12월 10일까지 얼리버드 최대 35% 할인';
swap('<title>체리 · 남친 맞팔 알리미 | 사전 예약</title>', '<title>체리 · 남친 맞팔 알리미</title>');
html = html.replaceAll('<span data-nosnippet data-reservation-badge>선착순 300명 프라이빗 오픈</span>', `<span data-nosnippet>${EARLYBIRD}</span>`);
swap('<p class="dock-label">선착순 300명 프라이빗 오픈</p>', `<p class="dock-label">${EARLYBIRD}</p>`);
swap('<p class="overline">프라이빗 오픈</p>', '<p class="overline">얼리버드 할인 중</p>');
swap('<h2 id="missed-title">이 서비스는 사전예약하는<br><em><span>300</span>명에게만 먼저 제공돼요</em></h2>',
  '<h2 id="missed-title">체리는 언제 닫힐지 몰라요<br><em>지금 등록해야 알 수 있어요</em></h2>');
swap('<p>체리는 선착순 300명에게만 먼저 열려요. 등록하지 않으면 남친이 누구랑 맞팔하든 모르고 지나가요.</p>',
  '<p>체리는 예고 없이 신규 등록을 닫을 수 있어요. 등록하지 않으면 남친이 누구랑 맞팔하든 모르고 지나가요. <b>12월 10일까지는 얼리버드 할인으로 최대 35% 저렴하게</b> 시작할 수 있어요.</p>');
swap('<p class="is-in"><b>사전예약 300명</b><span>누군지 바로 알아요.</span></p>', '<p class="is-in"><b>지금 등록한 사람</b><span>누군지 바로 알아요.</span></p>');
html = html.replace(/<p class="waitlist-lede"[^>]*>[\s\S]*?<\/p>/, '<p class="waitlist-lede">12월 10일까지 결제하면 얼리버드 할인으로 최대 35% 저렴하게 시작할 수 있어요.</p>');
html = html.replace(/\s*<p class="waitlist-condition"[\s\S]*?<\/p>/, '');
html = html.replace(/\s*<div class="countdown" data-countdown[^>]*><\/div>/, '');
// FAQ: the reservation question becomes the early-bird one; private-account answers follow the 12/1 scope.
swap('<details><summary>사전 예약하면 무엇을 받나요?</summary><p>체리는 사전 예약한 분께만 먼저 특별혜택가로 오픈돼요. 서비스 오픈 시 남겨주신 연락처로 출시 소식과 이용 혜택을 안내해 드려요.</p></details>',
  '<details><summary>얼리버드 할인은 언제까지인가요?</summary><p>12월 10일까지 결제하면 1개월 구독은 월 7,900원(21% 할인), 6개월 구독은 39,000원(35% 할인)으로 시작할 수 있어요. 언제든 해지할 수 있어요.</p></details>');
html = html.replace(/<details><summary>비공개 계정도 가능한가요\?<\/summary><p>[\s\S]*?<\/p><\/details>/,
  '<details><summary>비공개 계정도 가능한가요?</summary><p>비공개 계정은 곧 지원될 예정이에요. 지금 비공개 계정을 입력하고 카카오로 로그인해 두면, 준비됐을 때 카카오톡으로 알려드려요.</p></details>');
swap('공개 계정이나 내가 팔로우 중인 비공개 계정이라면 괜찮아요.', '공개 계정이라면 괜찮아요.');
swap('비공개 계정은 내가 팔로우 중인 계정만 가능해요.', '비공개 계정은 곧 지원될 예정이에요.');
swap('<span>사전 예약 연락처는 예약 관리와 출시 알림·혜택 발송에만 쓰고, 목적이 달성되면 파기해요. 사전 예약에서는 결제 정보를 받지 않아요.</span>',
  '<span>카드 정보는 결제창에서만 입력하고, 체리에는 저장되지 않아요. 구독을 해지하면 다음 결제부터 청구되지 않아요.</span>');
html = html.replace(/\s*<template id="countdown-template">[\s\S]*?<\/template>/, '');
swap('<h2 id="waitlist-title">지금 등록해야<br>출시 알림과 혜택을<br>받을 수 있어요.</h2>', '<h2 id="waitlist-title">지금 등록해야<br>얼리버드 할인을<br>받을 수 있어요.</h2>');
// The early-bird badges get a clock instead of the private-open lock.
html = html.replace(/<p class="offer-label offer-label--private"><svg class="icon"[^>]*>[\s\S]*?<\/svg>(<span data-nosnippet>12월)/g,
  '<p class="offer-label offer-label--private"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2"/><path d="M9.5 2.5h5"/></svg>$1');
// Meta/OG tags still say 사전예약; the real page rewrites them (not visible in the mockup).
const body = html.slice(html.indexOf('<body'));
for (const left of ['300명', '프라이빗 오픈', '11월 30일', '사전 예약', '사전예약', '그로블', 'Groble']) {
  if (body.includes(left)) throw new Error(`reservation copy left: ${left}`);
}

writeFileSync(here('./01-landing.html'), html);
console.log('wrote 01-landing.html');
