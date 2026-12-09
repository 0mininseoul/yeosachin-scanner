import { parseReservationSource, sourceFromReferrer } from './reservation-source.mjs';
import { cherryAttribution, cherryAttributionCookie } from './attribution.mjs';
import { cherryEntryCookieFor, cherryEntryFromVisit, readCherryEntryCookie } from './entry-source.mjs';

// The landing is served from the Cherry host, which cannot read the main host's session, so the main host is asked
// whether this browser is signed in. A signed-in member gets a 내 서비스 button in place of 로그인.
const headerLogin = document.querySelector('.header-login');
if (headerLogin) {
  fetch(new URL('/api/cherry/session', headerLogin.href), { credentials: 'include', cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((session) => {
      if (session?.signedIn !== true) return;
      headerLogin.innerHTML = '내 서비스<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
      headerLogin.href = new URL('/cherry/home', headerLogin.href).href;
      headerLogin.classList.add('is-member');
      headerLogin.removeAttribute('aria-haspopup');
    })
    .catch(() => {});
}

// 로그인 opens the Kakao login right here instead of the login screen. Its button opens a main-host page that hands
// over to Kakao at once (/cherry/login/kakao). Without dialog support the link still goes to the login screen.
const loginDialog = document.querySelector('#login-dialog');
if (headerLogin && loginDialog && typeof loginDialog.showModal === 'function') {
  const kakao = loginDialog.querySelector('[data-login-kakao]');
  headerLogin.addEventListener('click', (event) => {
    if (headerLogin.classList.contains('is-member') || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    document.documentElement.classList.add('is-locked');
    loginDialog.showModal();
    // The dialog itself takes focus, so a tap does not light up the close button's focus ring. Tab reaches the controls.
    loginDialog.focus();
  });
  loginDialog.addEventListener('close', () => {
    document.documentElement.classList.remove('is-locked');
    kakao?.removeAttribute('aria-busy');
  });
  // A press and release both on the dimmed backdrop close it (they land on the dialog itself; the card fills the
  // dialog). A drag that starts in the card, such as selecting text, does not.
  let pressedBackdrop = false;
  loginDialog.addEventListener('pointerdown', (event) => { pressedBackdrop = event.target === loginDialog; });
  loginDialog.addEventListener('click', (event) => {
    if (pressedBackdrop && event.target === loginDialog) loginDialog.close();
    pressedBackdrop = false;
  });
  loginDialog.querySelector('[data-login-close]')?.addEventListener('click', () => loginDialog.close());
  kakao?.addEventListener('click', (event) => {
    // Opening it in a new tab leaves this one as it was.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    kakao.setAttribute('aria-busy', 'true');
    // Should the browser not leave (a cancelled load), the button works again.
    window.setTimeout(() => kakao.removeAttribute('aria-busy'), 5000);
  });
  // Back from Kakao may bring this page back from the browser's cache: the button works again.
  window.addEventListener('pageshow', (event) => { if (event.persisted) kakao?.removeAttribute('aria-busy'); });
}

const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const sourceKey = 'cherry:pre-reservation:2026-11:source';
const adVariant = document.documentElement.hasAttribute('data-organic-concept')
  ? undefined
  : document.documentElement.dataset.variant;

function getReservationSource() {
  const params = new URLSearchParams(window.location.search);
  const taggedSource = parseReservationSource(params.get('utm_source'));
  if (!taggedSource && (adVariant || params.has('utm_source'))) return undefined;

  const source = taggedSource ?? sourceFromReferrer(document.referrer);
  try {
    if (source) window.sessionStorage.setItem(sourceKey, source);
    else return parseReservationSource(window.sessionStorage.getItem(sourceKey));
  } catch {
    // Storage may be unavailable in in-app or private browsers.
  }
  return source;
}

// Remember where this visit came from for a later subscription, using the reservation's rules.
// A visit that says nothing leaves an earlier one in place. This runs first so a page that fails
// further down (an older cached page without the ID field, say) still records it.
{
  const attribution = cherryAttribution({ source: getReservationSource(), variant: adVariant });
  if (attribution) {
    try {
      document.cookie = cherryAttributionCookie(attribution, window.location.hostname);
    } catch {
      // A blocked cookie only loses the attribution, never the page.
    }
  }
}

// Where this visit came from (ad tags, ad arm, referrer host), for the console's ID lookup list. The first visit
// that says something wins for a day; the lookup on the start screen reads it.
try {
  const entry = cherryEntryFromVisit({ search: window.location.search, referrer: document.referrer, arm: adVariant });
  const line = cherryEntryCookieFor(readCherryEntryCookie(document.cookie), entry, window.location.hostname);
  if (line) document.cookie = line;
} catch {
  // Bookkeeping only: a blocked cookie loses the entry, never the page.
}

// The opening runs on CSS alone; any tap, key or scroll goes straight to the page.
const openingOver = new Promise((resolve) => {
  const root = document.documentElement;
  const intro = document.querySelector('[data-intro]');
  if (!root.classList.contains('intro-on')) {
    resolve();
    return;
  }
  const skipEvents = ['click', 'keydown', 'wheel', 'touchmove'];
  const finish = () => {
    for (const name of skipEvents) window.removeEventListener(name, skip);
    intro.remove(); // .intro-on stays: the hero entrance takes its delay from it
  };
  const skip = () => {
    if (root.classList.contains('intro-skip')) return;
    root.classList.add('intro-skip');
    // Skipping drops the entrance delay, so play the hero entrance from its first frame.
    for (const area of document.querySelectorAll('.site-header, .hero')) {
      for (const animation of area.getAnimations({ subtree: true })) animation.currentTime = 0;
    }
    resolve();
    setTimeout(finish, 260);
  };
  for (const name of skipEvents) window.addEventListener(name, skip, { once: true, passive: true });
  intro.addEventListener('animationend', ({ animationName }) => {
    if (animationName !== 'intro-iris') return;
    resolve();
    finish();
  });
  if (getComputedStyle(intro).visibility === 'hidden') {
    resolve();
    finish();
  }
});

// The sample film plays by itself while it is on screen: the alert, a tap, then the report scrolling once.
const FILM_SCENES = [
  ['wait', 500, 0], ['message', 1850, 0], ['reach', 600, 0], ['press', 260, 0],
  ['profile', 2400, 1],
  ['posts', 2400, 2], ['summary', 2750, 2], ['out', 450, 2],
];

function playFilm(film) {
  const screen = film.querySelector('[data-film-window]');
  const view = film.querySelector('[data-film-view]');
  const scroller = film.querySelector('[data-film-scroll]');
  const button = film.querySelector('.chat-button');
  const steps = document.querySelector('[data-film-steps]');
  const beats = Array.from(steps.children);
  let timer = 0;
  let current = 0;
  let visible = false;
  film.classList.add('is-live');
  steps.classList.add('is-live');
  beats.forEach((beat, index) => {
    const length = FILM_SCENES.reduce((sum, [, ms, owner]) => sum + (owner === index ? ms : 0), 0);
    beat.style.setProperty('--beat', `${length}ms`);
  });

  // Layout positions, unaffected by the transforms that are still running.
  function offsetWithin(element, root) {
    let x = 0;
    let y = 0;
    for (let node = element; node && node !== root; node = node.offsetParent) {
      x += node.offsetLeft;
      y += node.offsetTop;
    }
    return [x, y];
  }

  function aim() {
    const [name] = FILM_SCENES[current];
    const down = ['posts', 'summary', 'out'].includes(name);
    scroller.style.setProperty('--y', down ? `${-Math.max(0, scroller.offsetHeight - view.clientHeight)}px` : '0px');
    const [x, y] = offsetWithin(button, screen);
    film.style.setProperty('--fx', `${Math.round(x + button.offsetWidth * 0.66)}px`);
    film.style.setProperty('--fy', `${Math.round(y + button.offsetHeight * 0.6)}px`);
  }

  function show(index) {
    current = index;
    const [name, ms, owner] = FILM_SCENES[index];
    film.dataset.scene = name;
    beats.forEach((beat, position) => {
      beat.classList.toggle('is-active', position === owner);
      beat.classList.toggle('is-done', position < owner);
    });
    aim();
    timer = setTimeout(() => show((index + 1) % FILM_SCENES.length), ms);
  }

  // Coming back into view starts the film, and its progress, from the top.
  function update() {
    clearTimeout(timer);
    for (const beat of beats) beat.classList.remove('is-active', 'is-done');
    void steps.offsetWidth;
    if (visible && !document.hidden) show(0);
  }

  film.dataset.scene = 'wait';
  aim();
  const observer = new IntersectionObserver((entries) => {
    const { intersectionRect, boundingClientRect, rootBounds } = entries[entries.length - 1];
    // Nearly half of the film, or most of the window when the window is shorter than that.
    const enough = Math.min(boundingClientRect.height * 0.45, (rootBounds ? rootBounds.height : window.innerHeight) * 0.6);
    const next = intersectionRect.height > 0 && intersectionRect.height >= enough;
    if (next === visible) return;
    visible = next;
    update();
  }, { threshold: Array.from({ length: 21 }, (_, index) => index / 20) });
  observer.observe(film);
  document.addEventListener('visibilitychange', update);
  window.addEventListener('resize', aim);

  // Back to the two still screens.
  return () => {
    clearTimeout(timer);
    observer.disconnect();
    document.removeEventListener('visibilitychange', update);
    window.removeEventListener('resize', aim);
    film.classList.remove('is-live');
    steps.classList.remove('is-live');
  };
}

const sampleFilm = document.querySelector('[data-film]');
if ('IntersectionObserver' in window) {
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let stopFilm = null;
  const followMotion = () => {
    if (motion.matches) {
      stopFilm?.();
      stopFilm = null;
    } else {
      stopFilm ??= playFilm(sampleFilm);
    }
  };
  followMotion();
  motion.addEventListener('change', followMotion);
}

// Reveal sections as they scroll in. Anything already on screen is shown immediately so nothing flashes.
if ('IntersectionObserver' in window && !prefersReducedMotion) {
  const targets = Array.from(document.querySelectorAll('[data-reveal]'));
  for (const target of targets) {
    if (target.getBoundingClientRect().top < window.innerHeight * 0.92) target.classList.add('is-revealed');
  }
  document.documentElement.classList.add('reveal-ready');
  const revealer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('is-revealed');
      revealer.unobserve(entry.target);
    }
  }, { rootMargin: '0px 0px -12% 0px' });
  for (const target of targets) if (!target.classList.contains('is-revealed')) revealer.observe(target);
}

// Load the three.js scenes only when WebGL works and the stage is about to be seen.
function canUseWebGL() {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2'));
  } catch {
    return false;
  }
}

function mountWhenNear(stage, load, onUnavailable) {
  if (!('IntersectionObserver' in window) || !canUseWebGL()) {
    onUnavailable?.();
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    if (!entries[entries.length - 1].isIntersecting) return;
    observer.disconnect();
    // Keep the static fallback when the 3D bundle cannot load.
    load().catch(() => onUnavailable?.());
  }, { rootMargin: '300px 0px' });
  observer.observe(stage);
}

// The film starts once the stage has finished its own entrance.
const heroStage = document.querySelector('[data-hero-stage]');
const stageLanded = openingOver.then(() => Promise.allSettled(heroStage.getAnimations().map((animation) => animation.finished)));
mountWhenNear(heroStage, async () => (await import('./3d/hero.js')).mountHero(heroStage, { startWhen: stageLanded }));
// The flow stage has no still version: without 3D, its written steps stand alone.
const flowStage = document.querySelector('[data-flow-stage]');
mountWhenNear(flowStage, async () => (await import('./3d/trust.js')).mountTrust(flowStage), () => { flowStage.hidden = true; });

const checkForm = document.querySelector('#check');
const checkInput = checkForm.querySelector('input[name="username"]');
const dock = document.querySelector('[data-dock]');
// The ID goes straight to the free check (a plain GET form, so it works before this script loads).
// A Meta ad arm travels as `v` like the attribution cookie; an organic concept only sets the wording,
// because `v` would record the visit as the ad arm.
{
  const concept = document.documentElement.dataset.variant;
  const carried = adVariant ? ['v', adVariant] : concept && concept !== 'bf' ? ['concept', concept] : null;
  if (carried) {
    const field = document.createElement('input');
    field.type = 'hidden';
    [field.name, field.value] = carried;
    checkForm.append(field);
  }
}

// Leaving the page drops analytics that has not been sent yet, so listeners may ask the form to wait
// for their delivery (`detail.waitUntil`), never longer than a moment.
const SUBMIT_WAIT_MS = 600;
let leaving = false;
window.addEventListener('pageshow', () => { leaving = false; });

checkForm.addEventListener('submit', (event) => {
  checkInput.value = checkInput.value.trim();
  if (!checkInput.value) {
    event.preventDefault();
    checkInput.focus();
    return;
  }
  if (leaving) {
    event.preventDefault();
    return;
  }
  const deliveries = [];
  // The Meta ad sets optimize for Lead: since the open, starting the free check is that lead.
  // Only the ad arm is named, as the reservation Lead did; the beacon gets a moment before the page leaves.
  if (typeof window.fbq === 'function') {
    window.fbq('track', 'Lead', { content_name: adVariant ?? 'none' });
    deliveries.push(new Promise((resolve) => setTimeout(resolve, 300)));
  }
  window.dispatchEvent(new CustomEvent('cherry-check-submitted', { detail: { waitUntil: (promise) => deliveries.push(promise) } }));
  if (!deliveries.length) return;
  event.preventDefault();
  leaving = true;
  const waited = new Promise((resolve) => setTimeout(resolve, SUBMIT_WAIT_MS));
  // form.submit() skips this handler, so the ID and the hidden fields go as they are.
  Promise.race([Promise.allSettled(deliveries), waited]).then(() => checkForm.submit());
});

for (const link of document.querySelectorAll('[data-check-cta]')) {
  link.addEventListener('click', (event) => {
    event.preventDefault();
    checkForm.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'center' });
    checkInput.focus({ preventScroll: true });
  });
}

// Floating button: visible after the ID field scrolls away, hidden near the bottom call to action.
const dockState = { heroVisible: true, ctaVisible: false };

function updateDock() {
  const show = !dockState.heroVisible && !dockState.ctaVisible;
  dock.classList.toggle('is-visible', show);
  dock.inert = !show;
}

if ('IntersectionObserver' in window) {
  dock.hidden = false;
  updateDock();
  const watcher = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.target.id === 'waitlist') dockState.ctaVisible = entry.isIntersecting;
      else dockState.heroVisible = entry.isIntersecting;
    }
    updateDock();
  });
  watcher.observe(checkForm);
  watcher.observe(document.querySelector('#waitlist'));
}

// Registration deadline countdown: the hero board and the floating bar run off one clock, down to the millisecond.
// The server swaps the deadline at each moment; a page opened just before hides the boards at zero.
// Only boards on screen are redrawn, and with reduced motion the clock moves once a second.
function startDeadlineCountdown() {
  const boards = Array.from(document.querySelectorAll('[data-deadline-at]'), (board) => ({
    board,
    endsAt: Date.parse(board.dataset.deadlineAt),
    digits: Array.from(board.querySelectorAll('.led strong'), (strong) => strong.firstChild),
    tiles: board.querySelectorAll('.led'),
    face: board.querySelector('[role="timer"]'),
    visible: true,
    previous: [],
  }));
  if (!boards.length) return;
  const endsAt = boards[0].endsAt;
  const spoken = document.querySelector('.countdown-caption span')?.textContent?.trim() || '마감까지';
  const hideAll = () => {
    for (const { board } of boards) board.hidden = true;
    for (const offer of document.querySelectorAll('.dock-offer')) offer.classList.remove('has-timer');
  };
  if (!Number.isFinite(endsAt) || endsAt <= Date.now()) {
    hideAll();
    return;
  }
  // Join the hero entrance where the line above it is, so the board rises in step with the copy.
  const entrance = document.querySelector('.hero-lede')?.getAnimations?.()[0]?.currentTime;
  for (const { board } of boards) {
    board.hidden = false;
    board.classList.add('is-live');
    board.closest('.dock-offer')?.classList.add('has-timer');
    if (entrance != null) for (const animation of board.getAnimations?.() ?? []) animation.currentTime = entrance;
  }
  if ('IntersectionObserver' in window) {
    const watcher = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const state = boards.find(({ board }) => board === entry.target);
        state.visible = entry.isIntersecting;
        if (!state.visible) state.previous = [];
      }
    });
    for (const { board } of boards) watcher.observe(board);
  }

  function draw(state, values) {
    const isFirstFrame = state.previous.length === 0;
    for (const [index, value] of values.entries()) {
      if (value === state.previous[index]) continue;
      state.digits[index].data = String(value).padStart(index === 4 ? 3 : 2, '0');
      if (index < 4 && !isFirstFrame && !prefersReducedMotion) {
        state.tiles[index].classList.remove('is-tick');
        void state.tiles[index].offsetWidth;
        state.tiles[index].classList.add('is-tick');
      }
    }
    if (values[3] !== state.previous[3]) {
      state.face?.setAttribute('aria-label', `${spoken} ${values[0]}일 ${values[1]}시간 ${values[2]}분 ${values[3]}초`);
    }
    state.previous = values;
  }

  function tick() {
    const remaining = endsAt - Date.now();
    if (remaining <= 0) {
      hideAll();
      return;
    }
    const seconds = Math.floor(remaining / 1_000);
    const values = [Math.floor(seconds / 86_400), Math.floor(seconds / 3_600) % 24, Math.floor(seconds / 60) % 60, seconds % 60, remaining % 1_000];
    for (const state of boards) if (state.visible) draw(state, values);
    // Counting down, the next whole second comes after the milliseconds left in this one.
    if (prefersReducedMotion) setTimeout(tick, (remaining % 1_000) + 5);
    else requestAnimationFrame(tick);
  }

  tick();
}

startDeadlineCountdown();
